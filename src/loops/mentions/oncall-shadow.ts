import { createHash } from "node:crypto";

/** One group's synthetic replay contract. Hosts must supply verified facts, not raw text/model scores. */
export const ONCALL_SHADOW_RULESET = "oncall-shadow-v1";

export type ShadowScope = {
  member: string;
  room: string;
  /** Explicit null means a verified room-level event, not an unknown topic. */
  topic: string | null;
  spaces: readonly string[];
};
type Stamp = { scope: ShadowScope; accessVersion: string; policyVersion: string };
export type ShadowGrant = Stamp & {
  active: boolean;
  authorization: "allowed" | "denied" | "unknown";
  validUntil: number;
};
type Ref = { space: string; ref: string; version: string };
type Binding =
  | { kind: "bound"; via: "ticket" | "reply-chain" | "explicit"; object: string; round: string }
  | { kind: "unbound" | "ambiguous" };
type Fact = "none" | "verified" | "unknown";
export type ShadowEvent = {
  scope: ShadowScope;
  /** Snapshot under which this event was allowed to reach this member. */
  accessVersion: string;
  id: string;
  version: string;
  binding: Binding;
  mention: "none" | "direct" | "unknown";
  request: Fact;
  progress: Fact;
  ack: "none" | "verified" | "self-handled" | "unknown";
  evidence: readonly ({ kind: "verified"; evidence: Ref } | { kind: "unknown" })[];
  /** No change is different from being unable to verify a possible change. */
  changes: readonly ("deadline" | "deterioration" | "reopen" | "unknown")[];
};
export type ShadowCase = Stamp & {
  object: string;
  round: string;
  phase: "open" | "closed";
  observedAt: number;
  knownEvidence: readonly Ref[];
  /** Separate proof that this member was already contacted in this bound round. */
  directContact?: { eventId: string; observedAt: number; validUntil: number };
  state?: { ref: Ref; validUntil: number };
};
export type ShadowClaim = Stamp & {
  event: { id: string; version: string; factsKey: string };
  phase: "pending" | "done";
  from: number;
  validUntil: number;
};
export type OncallShadowInput = {
  /** Supplied by the replay; the classifier never reads a clock. */
  at: number;
  grant: ShadowGrant;
  event: ShadowEvent;
  caseSnapshot?: ShadowCase;
  claim?: ShadowClaim;
};

export type OncallShadowPlan =
  | { action: "blocked"; reason: "not-authorized" | "outside-scope" | "stale-access" }
  | { action: "wait"; reason: "claimed-current-event" }
  | { action: "quiet"; reason: "handled-current-event" | "ack-only" | "self-handled" | "same-evidence-version" }
  | { action: "deep"; reason: "deadline-change" | "deterioration" | "verified-reopen" | "explicit-request" | "unresolved-direct-mention"; status?: Ref }
  | { action: "delta"; reason: "new-verified-evidence"; evidence: readonly Ref[]; status?: Ref }
  | { action: "status"; reason: "known-current-state"; status: Ref }
  | { action: "check-status"; reason: "missing-or-stale-state" }
  | { action: "review"; reason: "ambiguous-binding" | "unverified-signal" | "case-not-open" | "no-verified-intent"; status?: Ref };

function validText(value: string) { return typeof value === "string" && value.trim().length > 0; }
function usableScope(scope: ShadowScope) {
  return validText(scope.member) && validText(scope.room) && (scope.topic === null || validText(scope.topic))
    && scope.spaces.length > 0 && scope.spaces.every(validText);
}
function sameScope(a: ShadowScope, b: ShadowScope) {
  return usableScope(a) && usableScope(b) && a.member === b.member && a.room === b.room && a.topic === b.topic
    && new Set(a.spaces).size === new Set(b.spaces).size && a.spaces.every(space => b.spaces.includes(space));
}
function current(stamp: Stamp, grant: ShadowGrant) {
  return stamp.accessVersion === grant.accessVersion && stamp.policyVersion === grant.policyVersion && sameScope(stamp.scope, grant.scope);
}
function recent(at: number, until: number) {
  return Number.isFinite(at) && Number.isFinite(until) && at < until;
}
function inScope(ref: Ref, scope: ShadowScope) {
  return validText(ref.ref) && validText(ref.version) && scope.spaces.includes(ref.space);
}
const refKey = (r: Ref) => JSON.stringify([r.space, r.ref, r.version]);
const copyRef = ({ space, ref, version }: Ref): Ref => ({ space, ref, version });
const canonical = (values: readonly string[]) => [...new Set(values)].sort();

/** A replay claim is tied to both the upstream version and the verified facts it had then.
 * A second delivery can establish a new fact without editing the upstream message. */
export function oncallShadowClaimEvent(event: ShadowEvent): ShadowClaim["event"] {
  const binding = event.binding.kind === "bound" ? [event.binding.kind, event.binding.object, event.binding.round] : [event.binding.kind];
  const evidence = canonical(event.evidence.map(e => e.kind === "verified" && inScope(e.evidence, event.scope) ? refKey(e.evidence) : "unknown"));
  const basis = [ONCALL_SHADOW_RULESET, binding, event.mention, event.request, event.progress, event.ack, canonical(event.changes), evidence];
  return { id: event.id, version: event.version, factsKey: createHash("sha256").update(JSON.stringify(basis)).digest("hex") };
}

/** A plan is an explanation for replay, not a lease, notification, tool call or authorization decision. */
export function classifyOncallShadow({ at, grant, event, caseSnapshot, claim }: OncallShadowInput): OncallShadowPlan {
  if (!grant.active || grant.authorization !== "allowed" || !recent(at, grant.validUntil)
    || !validText(grant.accessVersion) || !validText(grant.policyVersion)) return { action: "blocked", reason: "not-authorized" };
  if (!sameScope(event.scope, grant.scope)) return { action: "blocked", reason: "outside-scope" };
  if (event.accessVersion !== grant.accessVersion) return { action: "blocked", reason: "stale-access" };
  if (!validText(event.id) || !validText(event.version)) return { action: "review", reason: "unverified-signal" };

  if (claim && current(claim, grant) && claim.event.id === event.id && claim.event.version === event.version
    && (claim.phase === "pending" || claim.phase === "done")
    && Number.isFinite(claim.from) && claim.from <= at && recent(at, claim.validUntil)
    && claim.event.factsKey === oncallShadowClaimEvent(event).factsKey) {
    return claim.phase === "pending" ? { action: "wait", reason: "claimed-current-event" }
      : { action: "quiet", reason: "handled-current-event" };
  }

  const link = event.binding;
  const known = link.kind === "bound" && validText(link.object) && validText(link.round)
    && caseSnapshot && current(caseSnapshot, grant) && Number.isFinite(caseSnapshot.observedAt) && caseSnapshot.observedAt <= at
    && caseSnapshot.object === link.object && caseSnapshot.round === link.round ? caseSnapshot : undefined;
  const status = event.progress === "verified" && known?.state && inScope(known.state.ref, grant.scope)
    && recent(at, known.state.validUntil) ? { status: copyRef(known.state.ref) } : {};
  // Keep a trusted progress reply independent of stronger signals in the same event.
  const { changes } = event;
  if (changes.includes("reopen")) return { action: "deep", reason: "verified-reopen" };
  if (changes.includes("deterioration")) return { action: "deep", reason: "deterioration", ...status };
  if (changes.includes("deadline")) return { action: "deep", reason: "deadline-change", ...status };
  if (event.request === "verified") return { action: "deep", reason: "explicit-request", ...(known?.phase === "open" ? status : {}) };

  const visible = event.evidence.flatMap(e => e.kind === "verified" && inScope(e.evidence, grant.scope) ? [copyRef(e.evidence)] : []);
  const uncertain = event.request === "unknown" || event.progress === "unknown" || event.mention === "unknown" || event.ack === "unknown"
    || changes.includes("unknown") || visible.length !== event.evidence.length;
  const ack = event.ack === "verified" || event.ack === "self-handled";
  const seen = new Set(known?.knownEvidence.map(refKey));
  const delta = [...new Map(visible.map(ref => [refKey(ref), ref])).entries()].filter(([key]) => !seen.has(key)).map(([, ref]) => ref);
  // Neither an open case nor a repeated attachment proves the member was already contacted.
  const contact = known?.phase === "open" ? known.directContact : undefined;
  const contacted = !!contact && validText(contact.eventId) && contact.eventId !== event.id
    && Number.isFinite(contact.observedAt) && contact.observedAt <= at && recent(at, contact.validUntil);
  if (event.mention === "direct" && !contacted
    && (uncertain || !ack && event.progress !== "verified" && (!known || !delta.length)))
    return { action: "deep", reason: "unresolved-direct-mention", ...(known?.phase === "open" ? status : {}) };
  if (link.kind === "ambiguous") return { action: "review", reason: "ambiguous-binding" };
  if (uncertain) return { action: "review", reason: "unverified-signal", ...status };

  if (delta.length) {
    if (known?.phase === "open") return { action: "delta", reason: "new-verified-evidence", evidence: delta, ...status };
    return { action: "review", reason: "case-not-open", ...status };
  }
  if (event.progress === "verified") return status.status ? { action: "status", reason: "known-current-state", status: status.status }
    : { action: "check-status", reason: "missing-or-stale-state" };
  if (visible.length) return { action: "quiet", reason: "same-evidence-version" };
  if (ack) return { action: "quiet", reason: event.ack === "self-handled" ? "self-handled" : "ack-only" };
  return { action: "review", reason: "no-verified-intent" };
}
