// A2 SQL prototype. No runtime entry point: only synthetic fixture DBs import this.
import { all, dbBackend, exec, one, run, tx, type Db } from "../../../../src/core/db.ts";
import {
  keepProtectionIntent, minimumDelivery, planModelAdmission, transitionProtection, usableModelRoute,
  type AdmissionAuthority, type BudgetRoot, type ModelAdmissionRequest, type ModelTaskPolicy, type ProtectionEvent,
  type ProtectionIntent, type ProtectionReceipt, type ProtectionRepresentation, type Readiness,
} from "../../../../src/kernel/agent/ai/budget-contract.ts";
import {
  requiredBudgetKeys, reserveModelAttempt, updateBudgetReceipt, type BudgetBalance, type BudgetBook,
  type BudgetReceipt, type ReceiptEvent, type ReceiptPhase,
} from "../../../../src/kernel/agent/ai/budget-receipts.ts";

export const schema = `
create table a2_roots (
  instance_id text not null, root_id text not null, body text not null,
  primary key(instance_id,root_id)
);
create table a2_invocations (
  instance_id text not null, root_id text not null, invocation_id text not null, body text not null,
  primary key(instance_id,root_id,invocation_id),
  foreign key(instance_id,root_id) references a2_roots(instance_id,root_id)
);
create table a2_balances (
  key text primary key, capacity integer not null, used integer not null default 0,
  check(used >= 0 and used <= capacity)
);
create table a2_receipts (
  instance_id text not null, root_id text not null, invocation_id text not null, attempt_id text not null,
  binding text not null unique, phase text not null, body text not null,
  primary key(instance_id,root_id,invocation_id,attempt_id),
  foreign key(instance_id,root_id,invocation_id) references a2_invocations(instance_id,root_id,invocation_id)
);
create table a2_protection (
  instance_id text not null, root_id text not null, obligation text not null,
  phase text not null, generation integer not null, body text not null,
  primary key(instance_id,root_id,obligation),
  foreign key(instance_id,root_id) references a2_roots(instance_id,root_id)
);`;

type Key = [instanceId: string, rootId: string, invocationId: string];
export type Attempt = { instanceId: string; request: ModelAdmissionRequest };
export type Grant = Pick<AdmissionAuthority, "scope" | "model" | "delivery"> & {
  task: ModelTaskPolicy;
  readiness: Readiness;
  sendWindow: "allowed" | "blocked" | "unknown";
};
type Body = { body: string };
type ReceiptRow = Body & { phase: ReceiptPhase };
type ProtectionRow = Body & { phase: ProtectionReceipt["phase"]; generation: number };
const enc = (value: unknown) => JSON.stringify(value);
const dec = <T>(row: Body | undefined): T | undefined => row && JSON.parse(row.body) as T;
function assertOne(changes: number | bigint) {
  if (Number(changes) !== 1) throw new Error("fixture compare-and-swap lost");
}
export const keyOf = ({ instanceId, request }: Attempt): Key => [instanceId, request.rootId, request.invocationId];
const wrap = <T>(db: Db, fn: () => T) => tx(db, fn, { mode: dbBackend(db) === "postgres" ? "deferred" : "immediate" });
const lock = (db: Db) => dbBackend(db) === "postgres" ? " for update" : "";

export function init(db: Db) { exec(db, schema); }
export function clear(db: Db) {
  wrap(db, () => exec(db, "delete from a2_protection; delete from a2_receipts; delete from a2_balances; delete from a2_invocations; delete from a2_roots;"));
}
export function seed(db: Db, root: BudgetRoot, invocationId: string, grant: Grant, balances: readonly BudgetBalance[]) {
  wrap(db, () => {
    run(db, "insert into a2_roots(instance_id,root_id,body) values(?,?,?) on conflict(instance_id,root_id) do nothing", root.instanceId, root.rootId, enc(root));
    const registered = one<Body>(db, "select body from a2_roots where instance_id=? and root_id=?" + lock(db), root.instanceId, root.rootId);
    if (registered?.body !== enc(root)) throw new Error("fixture root is immutable");
    run(db, "insert into a2_invocations(instance_id,root_id,invocation_id,body) values(?,?,?,?)", root.instanceId, root.rootId, invocationId, enc(grant));
    for (const b of balances) run(db, "insert into a2_balances(key,capacity,used) values(?,?,?) on conflict(key) do nothing", b.key, b.limit, b.used);
  });
}
function readGrant(db: Db, [instanceId, rootId, invocationId]: Key) {
  // On PostgreSQL, these rows (not a process/global advisory lock) serialize same-root claims and grant writes.
  const root = dec<BudgetRoot>(one(db, "select body from a2_roots where instance_id=? and root_id=?" + lock(db), instanceId, rootId));
  if (!root) return null;
  const grant = dec<Grant>(one(db, "select body from a2_invocations where instance_id=? and root_id=? and invocation_id=?" + lock(db), instanceId, rootId, invocationId));
  if (!grant) return null;
  const { model, delivery, scope } = grant;
  const authority: AdmissionAuthority = { root, invocationId, model, delivery, scope };
  return { authority, grant };
}
export function replaceGrant(db: Db, attempt: Attempt, grant: Grant, held?: () => void) {
  const key = keyOf(attempt);
  wrap(db, () => {
    if (!readGrant(db, key)) throw new Error("missing fixture grant");
    assertOne(run(db, "update a2_invocations set body=? where instance_id=? and root_id=? and invocation_id=?", enc(grant), ...key).changes);
    held?.();
  });
}

function balancesFor(db: Db, keys: readonly string[]) {
  const rows: BudgetBalance[] = [];
  // Stable order across different roots sharing an account/payer/instance.
  for (const key of [...keys].sort()) {
    const b = one<{ key: string; used: number; limit_value: number }>(db, "select key,capacity as limit_value,used from a2_balances where key=?" + lock(db), key);
    if (b) rows.push({ key: b.key, used: b.used, limit: b.limit_value });
  }
  return rows;
}
function receiptRows(db: Db, [instanceId, rootId]: Key): BudgetReceipt[] {
  return all<ReceiptRow>(db, "select body,phase from a2_receipts where instance_id=? and root_id=?", instanceId, rootId)
    .map(row => ({ ...dec<BudgetReceipt>(row)!, phase: row.phase }));
}
function setBalances(db: Db, old: readonly BudgetBalance[], next: readonly BudgetBalance[]) {
  for (const prev of old) {
    const b = next.find(next => next.key === prev.key)!;
    if (prev.used !== b.used) assertOne(run(db, "update a2_balances set used=? where key=? and used=? and capacity=?",
      b.used, b.key, prev.used, prev.limit).changes);
  }
}
function setReceipt(db: Db, receipt: BudgetReceipt, phase: ReceiptPhase) {
  assertOne(run(db, "update a2_receipts set phase=? where binding=? and phase=?", phase, receipt.binding, receipt.phase).changes);
}

function protectionRow(db: Db, [instanceId, rootId]: Key, obligation: string) {
  const row = one<ProtectionRow>(db, "select body,phase,generation from a2_protection where instance_id=? and root_id=? and obligation=?",
    instanceId, rootId, obligation);
  const receipt = dec<ProtectionReceipt>(row);
  if (receipt && (receipt.phase !== row?.phase || receipt.generation !== row.generation)) throw new Error("fixture invalid protection row");
  return receipt;
}
function setProtection(db: Db, [instanceId, rootId]: Key, previous: ProtectionReceipt | undefined, next: ProtectionReceipt) {
  if (!previous) {
    run(db, "insert into a2_protection(instance_id,root_id,obligation,phase,generation,body) values(?,?,?,?,?,?)",
      instanceId, rootId, next.intent.obligationKey, next.phase, next.generation, enc(next));
  } else if (previous !== next) {
    assertOne(run(db, "update a2_protection set phase=?,generation=?,body=? where instance_id=? and root_id=? and obligation=? and phase=? and generation=?",
      next.phase, next.generation, enc(next), instanceId, rootId, previous.intent.obligationKey, previous.phase, previous.generation).changes);
  }
}
function keepProtection(db: Db, key: Key, intent: ProtectionIntent | null) {
  if (!intent) return;
  const previous = protectionRow(db, key, intent.obligationKey);
  setProtection(db, key, previous, keepProtectionIntent(previous, intent));
}

export function reserve(db: Db, attempt: Attempt, clock: () => number, held?: () => void) {
  return wrap(db, () => {
    const key = keyOf(attempt), auth = readGrant(db, key);
    if (!auth) return { state: "not-registered" } as const;
    const { request } = attempt, { authority, grant } = auth;
    const plan = planModelAdmission(grant.task, request, authority, grant.readiness, clock());
    const route = plan.next === "reserve" && usableModelRoute(authority, plan.stage);
    const balances = route ? balancesFor(db, requiredBudgetKeys(authority, route)) : [];
    // Read the clock again after every wait; the same locked grant/windows are revalidated.
    const result = reserveModelAttempt({ balances, receipts: receiptRows(db, key) }, grant.task, request, authority, grant.readiness, clock());
    keepProtection(db, key, result.state === "planned" ? result.plan.minimum : result.minimum);
    if (result.state !== "reserved") return { state: result.state, plan: result.state === "planned" ? result.plan : null };
    setBalances(db, balances, result.book.balances);
    run(db, "insert into a2_receipts(instance_id,root_id,invocation_id,attempt_id,binding,phase,body) values(?,?,?,?,?,?,?)",
      ...key, request.attemptId, result.receipt.binding, result.receipt.phase, enc(result.receipt));
    held?.();
    return { state: result.state, binding: result.receipt.binding } as const;
  });
}

export function armModel(db: Db, attempt: Attempt, binding: string, clock: () => number, held?: () => void) {
  return wrap(db, () => {
    const key = keyOf(attempt), auth = readGrant(db, key);
    if (!auth) return { phase: null };
    const receipts = receiptRows(db, key);
    const receipt = receipts.find(row => sameAttempt(row, attempt, binding));
    if (!receipt) return { phase: null };
    const { authority, grant } = auth;
    const balances = balancesFor(db, receipt.keys);
    const now = clock(), event = { kind: "arm" as const, authority, now, sendWindow: grant.sendWindow };
    const result = updateBudgetReceipt({ receipts, balances }, binding, event);
    keepProtection(db, key, result.minimum);
    const route = usableModelRoute(authority, receipt.stage);
    if (!result.phase || balances.length !== receipt.keys.length || balances.some(b => b.used < 1) || route?.policyVersion !== grant.task.version)
      return { phase: null };
    setReceipt(db, receipt, result.phase);
    held?.();
    return { phase: result.phase };
  });
}
function sameAttempt(row: BudgetReceipt, attempt: Attempt, binding: string) {
  return row.binding === binding && row.request.invocationId === attempt.request.invocationId
    && row.request.attemptId === attempt.request.attemptId && row.request.stage === attempt.request.stage;
}
export function reconcileModel(db: Db, attempt: Attempt, event: Exclude<ReceiptEvent, { kind: "arm" }>) {
  return wrap(db, () => {
    const key = keyOf(attempt);
    if (!readGrant(db, key)) return { phase: null };
    const receipts = receiptRows(db, key), receipt = receipts.find(row => sameAttempt(row, attempt, event.binding));
    if (!receipt) return { phase: null };
    const book: BudgetBook = { receipts, balances: balancesFor(db, receipt.keys) };
    const result = updateBudgetReceipt(book, event.binding, event);
    if (!result.phase || !result.book) return { phase: null };
    setBalances(db, book.balances, result.book.balances);
    setReceipt(db, receipt, result.phase);
    return { phase: result.phase };
  });
}

export function syncProtection(db: Db, attempt: Attempt, clock: () => number) {
  return wrap(db, () => {
    const key = keyOf(attempt), auth = readGrant(db, key);
    const intent = auth ? minimumDelivery(auth.authority, clock()) : null;
    keepProtection(db, key, intent);
    return intent && protectionRow(db, key, intent.obligationKey);
  });
}
export function armProtection(db: Db, attempt: Attempt, expected: ProtectionReceipt, representation: ProtectionRepresentation, clock: () => number, held?: () => void) {
  return wrap(db, () => {
    const key = keyOf(attempt), auth = readGrant(db, key);
    const receipt = protectionRow(db, key, expected.intent.obligationKey);
    if (!auth || !receipt || receipt.generation !== expected.generation || receipt.phase !== expected.phase
      || receipt.intent.actionKey !== expected.intent.actionKey || receipt.intent.until !== expected.intent.until
      || receipt.intent.scopeStamp !== expected.intent.scopeStamp || receipt.intent.deliveryStamp !== expected.intent.deliveryStamp) return null;
    const next = transitionProtection(receipt, { kind: "arm", authority: auth.authority, now: clock(), representation });
    if (!next) return null;
    setProtection(db, key, receipt, next);
    held?.();
    return next;
  });
}
export function reconcileProtection(db: Db, attempt: Attempt, obligation: string, event: Exclude<ProtectionEvent, { kind: "arm" }>) {
  return wrap(db, () => {
    const key = keyOf(attempt);
    if (!readGrant(db, key)) return null;
    const receipt = protectionRow(db, key, obligation);
    const next = receipt ? transitionProtection(receipt, event) : null;
    if (next) setProtection(db, key, receipt, next);
    return next;
  });
}
export const inspect = (db: Db) => ({
  balances: all<{ key: string; used: number }>(db, "select key,used from a2_balances order by key"),
  receipts: all<{ phase: ReceiptPhase }>(db, "select phase from a2_receipts order by binding").map(r => r.phase),
  protection: all<Body>(db, "select body from a2_protection order by obligation").map(r => dec<ProtectionReceipt>(r)!),
});
