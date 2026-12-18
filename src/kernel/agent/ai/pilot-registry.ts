// Unwired, host-only registration for one future pilot. This is not an ACL checker, credential
// reader, a model admission gate, or a schema installer.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { dbBackend, one, run, tx, type Db } from "../../../core/db.ts";

const entryId = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
const ref = z.uuid().refine(value => value === value.toLowerCase()), instant = z.number().int().safe().nonnegative();
// Opaque references come from independent host authorities; there are no payloads, URLs, raw
// account IDs, aliases, secrets, versions derived from key bytes, or arbitrary metadata fields.
const bindingInput = z.object({
  instanceId: ref, bindingId: ref, connectionKind: z.literal("instance-provider-key"),
  connectionRef: ref, connectionVersion: ref, routeRef: ref, routeVersion: ref,
  issuer: z.enum(["ark", "openai", "cloudflare", "openrouter", "typesafe"]),
  quotaKind: z.enum(["account", "organization", "project", "shared-pool"]),
  quotaAccountRef: ref, accountProofRef: ref, until: instant,
}).strict();
const approvalInput = z.object({
  instanceId: ref, bindingId: ref, approvalId: ref, payerRef: ref, beneficiaryRef: ref, senderRef: ref,
  resourceRef: ref, scopeGrantRef: ref, fundingProofRef: ref, until: instant,
}).strict();
const rootInput = z.object({ instanceId: ref, bindingId: ref, approvalId: ref, occurrenceRef: ref, deadline: instant }).strict();
const readInput = z.object({ instanceId: ref, rootId: ref, invocationId: ref }).strict();
const revokeInput = z.object({ instanceId: ref, id: ref, generation: z.number().int().min(1).max(2_147_483_646) }).strict();
export type PilotBindingInput = z.infer<typeof bindingInput>;
export type PilotApprovalInput = z.infer<typeof approvalInput>;
export type PilotRootInput = z.infer<typeof rootInput>;
export type PilotReadInput = z.infer<typeof readInput>;
export type PilotRevokeInput = z.infer<typeof revokeInput>;

type LiveBinding = { generation: number; until_ms: number; revoked_ms: number | null };
type LiveApproval = LiveBinding & { binding_id: string; binding_generation: number; entry: string };
type RootRow = { id: string; invocation_id: string; binding_id: string; approval_id: string; deadline_ms: number; revoked_ms: number | null };
type Joined = {
  root_generation: number; deadline_ms: number; binding_id: string; binding_generation: number;
  approval_id: string; approval_generation: number; connection_kind: PilotBindingInput["connectionKind"]; connection_ref: string; connection_version: string; route_ref: string; route_version: string;
  issuer: PilotBindingInput["issuer"]; quota_kind: PilotBindingInput["quotaKind"]; quota_account_ref: string; account_proof_ref: string;
  payer_ref: string; beneficiary_ref: string; sender_ref: string; resource_ref: string; scope_grant_ref: string; funding_proof_ref: string;
};
export type PilotRegistration = Readonly<{
  entry: string; instanceId: string; rootId: string; rootGeneration: number; invocationId: string; deadline: number;
  bindingId: string; bindingGeneration: number; approvalId: string; approvalGeneration: number;
  connectionKind: PilotBindingInput["connectionKind"]; connectionRef: string; connectionVersion: string; routeRef: string; routeVersion: string;
  issuer: PilotBindingInput["issuer"]; quotaKind: PilotBindingInput["quotaKind"]; quotaAccountRef: string; accountProofRef: string;
  payerRef: string; beneficiaryRef: string; senderRef: string; resourceRef: string; scopeGrantRef: string; fundingProofRef: string;
}>;
type Registered = { state: "registered" | "existing"; instanceId: string; rootId: string; invocationId: string };
type RegisterResult = Registered | { state: "unknown" | "conflict" };

const live = <T extends LiveBinding>(row: T | undefined, at: number): row is T =>
  !!row && row.revoked_ms === null && row.until_ms > at;
const transaction = <T>(db: Db, work: () => T) => tx(db, work, { mode: dbBackend(db) === "postgres" ? "deferred" : "immediate" });
// The SQL facade maps PG unique to the same code as SQLite. SQLite reports PRIMARY KEY separately.
const uniqueViolation = (error: unknown) => error instanceof Error && "errcode" in error && (error.errcode === 2067 || error.errcode === 1555);
function insertOnce(db: Db, work: () => boolean) {
  try { return transaction(db, work); }
  catch (error) { if (uniqueViolation(error)) return false; throw error; }
}

// Registration/revocation are infrequent. SQLite serializes writers; PostgreSQL locks the exact
// parent rows (binding first, then approval). No PostgreSQL whole-application advisory lock.
function lockedBinding(db: Db, instanceId: string, id: string) {
  return dbBackend(db) === "postgres"
    ? one<LiveBinding>(db, "select generation,until_ms,revoked_ms from decision_pilot_bindings where instance_id=? and id=? for update", instanceId, id)
    : one<LiveBinding>(db, "select generation,until_ms,revoked_ms from decision_pilot_bindings where instance_id=? and id=?", instanceId, id);
}
function lockedApproval(db: Db, instanceId: string, id: string) {
  return dbBackend(db) === "postgres"
    ? one<LiveApproval>(db, "select entry,binding_id,binding_generation,generation,until_ms,revoked_ms from decision_pilot_approvals where instance_id=? and id=? for update", instanceId, id)
    : one<LiveApproval>(db, "select entry,binding_id,binding_generation,generation,until_ms,revoked_ms from decision_pilot_approvals where instance_id=? and id=?", instanceId, id);
}

/** Host callers must already have independently verified the instance credential, route and quota entity.
 * This store does not check the provenance of a syntactically valid proof reference. */
function installPilotBinding(db: Db, input: PilotBindingInput, clock: () => number = Date.now): boolean {
  const b = bindingInput.parse(input);
  return insertOnce(db, () => {
    if (b.until <= instant.parse(clock())) return false;
    run(db, `insert into decision_pilot_bindings(instance_id,id,connection_kind,connection_ref,connection_version,route_ref,route_version,
      issuer,quota_kind,quota_account_ref,account_proof_ref,until_ms) values(?,?,?,?,?,?,?,?,?,?,?,?)`,
      b.instanceId, b.bindingId, b.connectionKind, b.connectionRef, b.connectionVersion, b.routeRef, b.routeVersion, b.issuer, b.quotaKind,
      b.quotaAccountRef, b.accountProofRef, b.until);
    return true;
  });
}

/** Record an already granted, non-transferable payer and resource grant against the exact live binding. */
function installPilotApproval(db: Db, entry: string, input: PilotApprovalInput, clock: () => number = Date.now): boolean {
  const a = approvalInput.parse(input);
  return insertOnce(db, () => {
    const binding = lockedBinding(db, a.instanceId, a.bindingId), at = instant.parse(clock());
    if (!live(binding, at) || a.until <= at || a.until > binding.until_ms) return false;
    run(db, `insert into decision_pilot_approvals(instance_id,id,entry,binding_id,binding_generation,payer_ref,beneficiary_ref,sender_ref,
      resource_ref,scope_grant_ref,funding_proof_ref,until_ms) values(?,?,?,?,?,?,?,?,?,?,?,?)`,
      a.instanceId, a.approvalId, entry, a.bindingId, binding.generation, a.payerRef, a.beneficiaryRef, a.senderRef,
      a.resourceRef, a.scopeGrantRef, a.fundingProofRef, a.until);
    return true;
  });
}

function registerPilotInvocation(db: Db, entry: string, input: PilotRootInput, clock: () => number = Date.now): RegisterResult {
  const r = rootInput.parse(input);
  const attempt = (): RegisterResult => transaction(db, () => {
    const binding = lockedBinding(db, r.instanceId, r.bindingId);
    const approval = lockedApproval(db, r.instanceId, r.approvalId);
    // Sample the trusted clock after both locks; waiting can cross expiry.
    const at = instant.parse(clock());
    if (!live(binding, at) || !live(approval, at) || approval.entry !== entry || approval.binding_id !== r.bindingId ||
      approval.binding_generation !== binding.generation || r.deadline <= at || r.deadline > approval.until_ms
      || r.deadline > binding.until_ms) return { state: "unknown" };
    const old = one<RootRow>(db, `select id,invocation_id,binding_id,approval_id,deadline_ms,revoked_ms from decision_pilot_roots
      where instance_id=? and entry=? and occurrence_ref=?`, r.instanceId, entry, r.occurrenceRef);
    if (old) {
      if (old.binding_id !== r.bindingId || old.approval_id !== r.approvalId || old.deadline_ms !== r.deadline) return { state: "conflict" };
      if (old.revoked_ms !== null) return { state: "unknown" };
      return { state: "existing", instanceId: r.instanceId, rootId: old.id, invocationId: old.invocation_id };
    }
    const rootId = randomUUID(), invocationId = randomUUID();
    run(db, `insert into decision_pilot_roots(instance_id,id,entry,occurrence_ref,invocation_id,binding_id,binding_generation,
      approval_id,approval_generation,deadline_ms) values(?,?,?,?,?,?,?,?,?,?)`,
      r.instanceId, rootId, entry, r.occurrenceRef, invocationId, r.bindingId, binding.generation,
      r.approvalId, approval.generation, r.deadline);
    return { state: "registered", instanceId: r.instanceId, rootId, invocationId };
  });
  // Distinct parents can attempt to claim one occurrence. Only a known duplicate starts another
  // transaction to inspect the winner; a failed/unknown commit is not retried here.
  try { return attempt(); }
  catch (error) { if (uniqueViolation(error)) return attempt(); throw error; }
}

function readPilotRegistration(db: Db, entry: string, input: PilotReadInput, clock: () => number = Date.now): PilotRegistration | null {
  const r = readInput.parse(input), at = instant.parse(clock());
  // One read snapshot for root, pinned approval, bound route and all of their revocations.
  const row = one<Joined>(db, `select r.generation as root_generation,r.deadline_ms,r.binding_id,r.binding_generation,r.approval_id,
    r.approval_generation,b.connection_kind,b.connection_ref,b.connection_version,b.route_ref,b.route_version,b.issuer,b.quota_kind,b.quota_account_ref,
    b.account_proof_ref,a.payer_ref,a.beneficiary_ref,a.sender_ref,a.resource_ref,a.scope_grant_ref,a.funding_proof_ref
    from decision_pilot_roots r
    join decision_pilot_approvals a on a.instance_id=r.instance_id and a.id=r.approval_id and a.generation=r.approval_generation
      and a.entry=r.entry and a.binding_id=r.binding_id and a.binding_generation=r.binding_generation
    join decision_pilot_bindings b on b.instance_id=r.instance_id and b.id=r.binding_id and b.generation=r.binding_generation
    where r.instance_id=? and r.id=? and r.invocation_id=? and r.entry=? and r.revoked_ms is null
      and a.revoked_ms is null and b.revoked_ms is null and r.deadline_ms>? and a.until_ms>? and b.until_ms>?`,
    r.instanceId, r.rootId, r.invocationId, entry, at, at, at);
  if (!row) return null;
  return {
    ...r, entry, rootGeneration: row.root_generation, deadline: row.deadline_ms,
    bindingId: row.binding_id, bindingGeneration: row.binding_generation, approvalId: row.approval_id, approvalGeneration: row.approval_generation,
    connectionKind: row.connection_kind, connectionRef: row.connection_ref, connectionVersion: row.connection_version, routeRef: row.route_ref, routeVersion: row.route_version,
    issuer: row.issuer, quotaKind: row.quota_kind, quotaAccountRef: row.quota_account_ref, accountProofRef: row.account_proof_ref,
    payerRef: row.payer_ref, beneficiaryRef: row.beneficiary_ref, senderRef: row.sender_ref, resourceRef: row.resource_ref,
    scopeGrantRef: row.scope_grant_ref, fundingProofRef: row.funding_proof_ref,
  };
}

// Keep A5's approval/binding/root valid until a dependent receipt commits in the same private DB.
// The root's references are immutable; the first unlocked read is only to learn the lock order.
function withLockedPilotRegistration<T>(db: Db, entry: string, input: PilotReadInput, clock: () => number, work: (row: PilotRegistration) => T): T | null {
  const ref = readInput.parse(input);
  return transaction(db, () => {
    const args = [ref.instanceId, ref.rootId, ref.invocationId, entry] as const;
    const route = one<Pick<RootRow, "binding_id" | "approval_id">>(db,
      "select binding_id,approval_id from decision_pilot_roots where instance_id=? and id=? and invocation_id=? and entry=?", ...args);
    if (!route || !lockedBinding(db, ref.instanceId, route.binding_id) || !lockedApproval(db, ref.instanceId, route.approval_id)) return null;
    const root = dbBackend(db) === "postgres"
      ? one(db, "select id from decision_pilot_roots where instance_id=? and id=? and invocation_id=? and entry=? for update", ...args)
      : one(db, "select id from decision_pilot_roots where instance_id=? and id=? and invocation_id=? and entry=?", ...args);
    if (!root) return null;
    const current = readPilotRegistration(db, entry, ref, clock);
    if (!current) return null;
    const result = work(current);
    if (result instanceof Promise) throw new Error("pilot transaction callback must be synchronous");
    return result;
  });
}

/** Revocation is terminal. Do not delete or recycle references; fresh approval uses a new reference.
 * Caller must already be authorized to revoke the named object. */
function revokePilotRegistration(db: Db, entry: string, kind: "binding" | "approval" | "root", input: PilotRevokeInput, clock: () => number = Date.now) {
  const r = revokeInput.parse(input), at = instant.parse(clock());
  const args = [at, r.instanceId, r.id, r.generation] as const;
  switch (kind) {
    case "binding": return Number(run(db, "update decision_pilot_bindings set revoked_ms=?,current_slot=null,generation=generation+1 where instance_id=? and id=? and generation=? and revoked_ms is null", ...args).changes) === 1;
    case "approval": return Number(run(db, "update decision_pilot_approvals set revoked_ms=?,generation=generation+1 where instance_id=? and id=? and generation=? and revoked_ms is null and entry=?", ...args, entry).changes) === 1;
    case "root": return Number(run(db, "update decision_pilot_roots set revoked_ms=?,generation=generation+1 where instance_id=? and id=? and generation=? and revoked_ms is null and entry=?", ...args, entry).changes) === 1;
  }
}

/** No default entry. Only the trusted host supplies its explicitly declared entry, never an API
 * caller or a model. This storage object does not look up declarations or prove the caller's rights. */
export function decisionPilotRegistry(db: Db, declaration: { readonly id: string }, clock: () => number = Date.now) {
  const entry = entryId.parse(declaration.id);
  return {
    installBinding: (input: PilotBindingInput) => installPilotBinding(db, input, clock),
    installApproval: (input: PilotApprovalInput) => installPilotApproval(db, entry, input, clock),
    register: (input: PilotRootInput) => registerPilotInvocation(db, entry, input, clock),
    read: (input: PilotReadInput) => readPilotRegistration(db, entry, input, clock),
    withLockedRead: <T>(input: PilotReadInput, work: (row: PilotRegistration) => T) => withLockedPilotRegistration(db, entry, input, clock, work),
    revoke: (kind: "binding" | "approval" | "root", input: PilotRevokeInput) => revokePilotRegistration(db, entry, kind, input, clock),
  };
}
