import { statSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import type { Config } from "../../../core/config.ts";
import { dbBackend, one, run, sqliteMainFilePath, type Db } from "../../../core/db.ts";
import type { DecisionQuestion } from "../../asks/decision.ts";
import { type AdmissionAuthority, type BudgetWindow, type ModelAdmissionRequest, type ModelRouteGrant, type ModelTaskPolicy } from "./budget-contract.ts";
import { requiredBudgetKeys, reserveModelAttempt, updateBudgetReceipt, type BudgetBalance } from "./budget-receipts.ts";
import { arkDecisionUrl } from "./ai-keys.ts";
import { decisionPilotRegistry, type PilotReadInput, type PilotRegistration } from "./pilot-registry.ts";

type Provider = Config["ai"]["providers"][number];
export type PilotDecisionMaterial = string | Record<string, unknown>;
/** Returned only by a trusted host's current proof lookup, not by a caller, model, API or run history.
 * The lookup separately verifies the entire packet, actual credential/route version, funding and
 * sender; the same material and credential returned here are the values used on the wire. */
export type PilotHostPacket = Readonly<{
  evidence: Pick<PilotRegistration, "instanceId" | "rootId" | "invocationId" | "bindingId" | "bindingGeneration"
    | "approvalId" | "approvalGeneration" | "connectionRef" | "connectionVersion" | "routeRef" | "routeVersion" | "issuer"
    | "quotaKind" | "quotaAccountRef" | "accountProofRef" | "payerRef" | "beneficiaryRef" | "senderRef" | "resourceRef"
    | "scopeGrantRef" | "fundingProofRef">;
  validUntil: number;
  sendWindow: "allowed" | "blocked" | "unknown";
  policyVersion: string;
  windows: ModelRouteGrant["windows"];
  provider: Provider;
  model: string;
  key: string; // transient; never persisted, logged or exposed to the caller
  material: PilotDecisionMaterial;
  question: DecisionQuestion;
}>;
export type PilotBudgetCaps = Readonly<{ root: number; payer: number; account: number; instance: number }>;
type Host = (ref: PilotReadInput) => PilotHostPacket | null;
type Row = { capacity: number; used: number; from_ms: number; until_ms: number };
const evidenceKeys = [
  "instanceId", "rootId", "invocationId", "bindingId", "bindingGeneration", "approvalId", "approvalGeneration",
  "connectionRef", "connectionVersion", "routeRef", "routeVersion", "issuer", "quotaKind", "quotaAccountRef", "accountProofRef",
  "payerRef", "beneficiaryRef", "senderRef", "resourceRef", "scopeGrantRef", "fundingProofRef",
] as const satisfies readonly (keyof PilotHostPacket["evidence"])[];
const quotaAccount = (row: PilotRegistration) => JSON.stringify([row.issuer, row.quotaKind, row.quotaAccountRef]);
const healthyTime = (n: number) => Number.isSafeInteger(n) && n >= 0;
export class DecisionPilotDenied extends Error {
  constructor() { super("决策试点未获当前发送许可"); this.name = "DecisionPilotDenied"; }
}

function databaseIdentity(db: Db) {
  if (!db.isOpen) return null;
  if (dbBackend(db) === "postgres") {
    // Compare the server-observed name, not connection strings that can alias the same database.
    // Two legitimate databases with the same name on separate clusters are conservatively denied.
    const name = one<{ name: string }>(db, "select pg_catalog.current_database() as name")?.name;
    return name ? ["postgres", name] : null;
  }
  const path = sqliteMainFilePath(db);
  if (!path) return null; // anonymous or memory stores are not durable, independently provable targets
  const stat = statSync(path, { bigint: true });
  return stat.isFile() && stat.ino !== 0n ? ["sqlite", `${stat.dev}:${stat.ino}`] : null;
}

function separateLedger(ledger: Db, application: Db) {
  if (ledger === application) return false;
  try {
    const a = databaseIdentity(ledger), b = databaseIdentity(application);
    return !!a && !!b && (a[0] !== b[0] || a[1] !== b[1]);
  } catch { return false; }
}

function checked(row: PilotRegistration, packet: PilotHostPacket | null, now: number) {
  if (!packet || packet.sendWindow !== "allowed" || !packet.policyVersion || !packet.model || !packet.provider.id ||
    row.issuer !== "ark" || packet.provider.kind !== "ark" || typeof packet.key !== "string" || !packet.key || /[\r\n]/.test(packet.key) ||
    !healthyTime(now) || !healthyTime(packet.validUntil) || now >= Math.min(row.deadline, packet.validUntil) ||
    evidenceKeys.some(field => packet.evidence[field] !== row[field])) return null;
  const url = arkDecisionUrl(packet.provider);
  if (!url) return null;
  return { url, packet };
}
function authority(row: PilotRegistration, packet: PilotHostPacket): AdmissionAuthority {
  return {
    invocationId: row.invocationId,
    root: { instanceId: row.instanceId, rootId: row.rootId, taskId: row.entry, forUserId: row.beneficiaryRef, payerId: row.payerRef,
      origin: "schedule", deadline: row.deadline },
    scope: { status: "allowed", stamp: row.scopeGrantRef },
    model: { status: "allowed", grantStamp: JSON.stringify(evidenceKeys.map(field => row[field])), policyVersion: packet.policyVersion,
      senderId: row.senderRef, payerId: row.payerRef, accountBucket: quotaAccount(row),
      windows: packet.windows, stages: ["decision-request"] },
  };
}
function dimensions(row: PilotRegistration, a: AdmissionAuthority) {
  const route = a.model!, keys = requiredBudgetKeys(a, route);
  const windows = [{ from: 0, until: row.deadline }, route.windows.payer, route.windows.account, route.windows.instance];
  return keys.map((key, i) => ({ key, from: windows[i].from, until: windows[i].until }));
}
function lockedBucket(db: Db, key: string) {
  return dbBackend(db) === "postgres"
    ? one<Row>(db, "select capacity,used,from_ms,until_ms from decision_pilot_balances where bucket=? for update", key)
    : one<Row>(db, "select capacity,used,from_ms,until_ms from decision_pilot_balances where bucket=?", key);
}
function validWindows(windows: ModelRouteGrant["windows"], now: number) {
  return ["payer", "account", "instance"].every(key => {
    const w = windows?.[key as keyof typeof windows] as BudgetWindow | undefined;
    return !!w && typeof w.id === "string" && !!w.id && healthyTime(w.from) && healthyTime(w.until) && w.from <= now && w.until > now;
  });
}
// The proof and the wire pair are pinned by value in RAM only. Never reuse this snapshot for a
// different registration or cache it between calls; a later read may change any of the fields.
const compareKeys = (a: { key: string }, b: { key: string }) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
function matches(initial: PilotHostPacket, fresh: PilotHostPacket, url: string, actual: string) {
  return evidenceKeys.every(field => initial.evidence[field] === fresh.evidence[field]) && url === actual && initial.key === fresh.key && initial.model === fresh.model && initial.provider.id === fresh.provider.id
    && initial.policyVersion === fresh.policyVersion && JSON.stringify(initial.provider.limits) === JSON.stringify(fresh.provider.limits)
    && ["payer", "account", "instance"].every(key => {
      const k = key as keyof ModelRouteGrant["windows"], a = initial.windows[k], b = fresh.windows[k];
      return a.id === b.id && a.from === b.from && a.until === b.until;
    })
    && JSON.stringify([initial.material, initial.question]) === JSON.stringify([fresh.material, fresh.question]);
}

class PilotController {
  readonly #registry;
  readonly #stop = new AbortController();
  readonly #db: Db;
  readonly #host: Host;
  readonly #clock: () => number;
  constructor(db: Db, declaration: { readonly id: string }, host: Host, clock: () => number) {
    this.#db = db; this.#host = host; this.#clock = clock;
    this.#registry = decisionPilotRegistry(db, declaration, clock);
  }
  stop() { this.#stop.abort(new DecisionPilotDenied()); }
  /** Explicit provisioning. A call never creates its own or enlarges an existing bucket. */
  provision(ref: PilotReadInput, caps: PilotBudgetCaps) {
    const limits = [caps.root, caps.payer, caps.account, caps.instance];
    if (limits.some(n => !Number.isInteger(n) || n < 0 || n > 2_147_483_647)) throw new DecisionPilotDenied();
    const attempt = () => this.#registry.withLockedRead(ref, row => {
      const at = this.#clock(), p = checked(row, this.#host(ref), at);
      if (this.#stop.signal.aborted || !p || !validWindows(p.packet.windows, at)) return false;
      const dims = dimensions(row, authority(row, p.packet)).map((dim, i) => ({ ...dim, limit: limits[i] }));
      dims.sort(compareKeys);
      const existing = dims.map(d => lockedBucket(this.#db, d.key));
      if (dims.some((d, i) => existing[i] && (existing[i]!.capacity !== d.limit ||
        existing[i]!.from_ms !== d.from || existing[i]!.until_ms !== d.until))) return false;
      for (const [i, d] of dims.entries()) if (!existing[i]) run(this.#db,
        "insert into decision_pilot_balances(bucket,capacity,from_ms,until_ms) values(?,?,?,?)", d.key, d.limit, d.from, d.until);
      return true;
    }) === true;
    // Independent roots can provision a shared bucket concurrently. Re-read only on known unique conflict.
    try { return attempt(); }
    catch (e) {
      if (e instanceof Error && "errcode" in e && (e.errcode === 1555 || e.errcode === 2067)) return attempt();
      throw e;
    }
  }
  /** Creates no receipt and holds no budget while the old minute queue waits. */
  prepare(app: Pick<App, "db">, ref: PilotReadInput) {
    if (this.#stop.signal.aborted || !separateLedger(this.#db, app.db)) throw new DecisionPilotDenied();
    const row = this.#registry.read(ref), at = this.#clock(), found = row && checked(row, this.#host(ref), at);
    if (!row || !found || !validWindows(found.packet.windows, at)) throw new DecisionPilotDenied();
    const packet = structuredClone(found.packet), url = found.url;
    // Capture a copy because callers cannot widen the packet while it waits.
    const refCopy = { instanceId: row.instanceId, rootId: row.rootId, invocationId: row.invocationId };
    return {
      url, packet, registeredAccount: JSON.stringify([row.instanceId, quotaAccount(row)]), signal: this.#stop.signal, deadline: Math.min(row.deadline, packet.validUntil),
      arm: (signal: AbortSignal) => {
        if (signal.aborted || this.#stop.signal.aborted || !separateLedger(this.#db, app.db)) throw new DecisionPilotDenied();
        const mayStartUntil = this.#claim(refCopy, packet, url, signal);
        // Commit can also be delayed. Withhold a now-expired send, but never undo the durable arm.
        if (typeof mayStartUntil !== "number" || this.#clock() >= mayStartUntil || signal.aborted || this.#stop.signal.aborted) throw new DecisionPilotDenied();
      },
    };
  }
  #claim(ref: PilotReadInput, expected: PilotHostPacket, url: string, signal: AbortSignal) {
    return this.#registry.withLockedRead(ref, row => {
      const ids = [row.instanceId, row.rootId, row.invocationId] as const;
      if (one(this.#db, "select 1 from decision_pilot_claims where instance_id=? and root_id=? and invocation_id=?", ...ids)) return false;
      const planned = dimensions(row, authority(row, expected)).sort(compareKeys);
      const balances: BudgetBalance[] = [];
      for (const d of planned) {
        const b = lockedBucket(this.#db, d.key);
        if (!b || b.from_ms !== d.from || b.until_ms !== d.until) return false;
        balances.push({ key: d.key, limit: b.capacity, used: b.used });
      }
      const fresh = this.#host(ref), at = this.#clock(), ready = checked(row, fresh, at);
      if (!ready || signal.aborted || this.#stop.signal.aborted || at >= expected.validUntil ||
        !validWindows(ready.packet.windows, at) || !matches(expected, ready.packet, url, ready.url)) return false;
      const a = authority(row, ready.packet);
      const task: ModelTaskPolicy = { taskId: row.entry, version: ready.packet.policyVersion, origins: ["schedule"], priority: "P2",
        onLightUnavailable: "hold", onCapacityUnavailable: "hold" };
      const request: ModelAdmissionRequest = { rootId: row.rootId, invocationId: row.invocationId,
        attemptId: row.invocationId, stage: "decision-request" };
      const reserved = reserveModelAttempt({ balances, receipts: [] }, task, request, a, "ready", at);
      if (reserved.state !== "reserved") return false;
      const armed = updateBudgetReceipt(reserved.book, reserved.receipt.binding, { kind: "arm", authority: a, now: at, sendWindow: "allowed" });
      if (armed.phase !== "may-have-started" || !armed.book) return false;
      for (const old of balances) {
        const next = armed.book.balances.find(b => b.key === old.key)!;
        if (Number(run(this.#db, "update decision_pilot_balances set used=? where bucket=? and used=? and capacity=?",
          next.used, old.key, old.used, old.limit).changes) !== 1) throw new DecisionPilotDenied();
      }
      run(this.#db, "insert into decision_pilot_claims(instance_id,root_id,invocation_id,phase,binding) values(?,?,?,?,?)",
        ...ids, armed.phase, reserved.receipt.binding);
      return Math.min(row.deadline, expected.validUntil, ready.packet.validUntil, ready.packet.windows.payer.until,
        ready.packet.windows.account.until, ready.packet.windows.instance.until);
    });
  }
}
export type DecisionPilot = PilotController;
/** Explicit trusted host only. No config, default caller, credential discovery or schema install. */
export function createDecisionPilot(db: Db, declaration: { readonly id: string }, host: Host, clock: () => number = Date.now): DecisionPilot {
  return new PilotController(db, declaration, host, clock);
}
