export type PortableTarget =
  | Readonly<{ transport: "http"; peerId: string }>
  | Readonly<{ transport: "ssh"; host: string; home: string }>;

export type PortableSourceIdentity =
  | Readonly<{ transport: "http"; origin: string; peerIdentity: string }>
  | Readonly<{ transport: "ssh"; account: string; hostKey: string; scriptDigest: string }>;

type Selection = Readonly<{ parts: readonly string[]; strip?: boolean; since?: string }>;
export type PortableScope = Readonly<{ parts: readonly string[]; strip: boolean; since: string | null; dryRun: boolean }>;
const portableParts = new Set(["library", "files", "repos", "runs"]);

export function portableScope(selection: Selection, dryRun = false): PortableScope | null {
  if (!Array.isArray(selection.parts)
    || (selection.strip !== undefined && typeof selection.strip !== "boolean") || typeof dryRun !== "boolean") return null;
  const parts = [...selection.parts];
  if (parts.some(part => !portableParts.has(part))) return null;
  if (selection.since !== undefined && (!selection.strip || typeof selection.since !== "string")) return null;
  const since = selection.since === undefined ? null : new Date(selection.since);
  if (since && !Number.isFinite(since.valueOf())) return null;
  return Object.freeze({ parts: Object.freeze([...new Set(parts)].sort()), strip: selection.strip ?? false,
    since: since?.toISOString() ?? null, dryRun });
}

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value === value.trim();
function normalizeIdentity(identity?: PortableSourceIdentity): PortableSourceIdentity | null {
  if (identity?.transport === "http" && nonempty(identity.origin) && nonempty(identity.peerIdentity)) {
    try {
      const url = new URL(identity.origin);
      if ((url.protocol === "https:" || url.protocol === "http:") && url.pathname === "/" && !url.search && !url.hash
        && !url.username && !url.password) return { transport: "http", origin: url.origin, peerIdentity: identity.peerIdentity };
    } catch { /* no usable origin */ }
  } else if (identity?.transport === "ssh" && nonempty(identity.account) && nonempty(identity.hostKey)
    && typeof identity.scriptDigest === "string" && /^[0-9a-f]{64}$/.test(identity.scriptDigest))
    return { transport: "ssh", account: identity.account, hostKey: identity.hostKey, scriptDigest: identity.scriptDigest };
  return null;
}

function sameTarget(a: PortableTarget, b: PortableTarget): boolean {
  if (a.transport === "http") return b.transport === "http" && a.peerId === b.peerId;
  return b.transport === "ssh" && a.host === b.host && a.home === b.home;
}

function sameIdentity(a: PortableSourceIdentity, b: PortableSourceIdentity): boolean {
  if (a.transport === "http") return b.transport === "http" && a.origin === b.origin && a.peerIdentity === b.peerIdentity;
  return b.transport === "ssh" && a.account === b.account && a.hostKey === b.hostKey && a.scriptDigest === b.scriptDigest;
}

type Verification = "http-source-prepared" | "ssh-v2-program-pinned";
const expectedVerification = (target: PortableTarget): Verification =>
  target.transport === "http" ? "http-source-prepared" : "ssh-v2-program-pinned";

declare const ticketType: unique symbol;
/** Opaque in-process capability. Clones and JSON cannot recreate its registration. */
export type PortableV2Ticket<T> = Readonly<{ [ticketType]: T }>;
export type BoundPortablePull = Readonly<{ target: PortableTarget; identity: PortableSourceIdentity; scope: PortableScope }>;
type FetchOnly<T> = (request: BoundPortablePull, signal?: AbortSignal) => Promise<T>;
type BoundV2<T> = { host: object; request: BoundPortablePull; fetchV2Only: FetchOnly<T> };
const tickets = new WeakMap<object, BoundV2<unknown>>();

/** Local host installation point AFTER actual verification, not itself a verifier. HTTP must verify
 * the prepared origin/peer; SSH must verify the account/host key and pin the v2 program. Again using
 * the legacy or rerouting peer transport from the supplied closure would violate this contract.
 * The explicit HTTP helper installs this only after live HTTPS pairing and negotiation. */
export function bindHostVerifiedPortableV2<T>(host: object, verified: {
  target: PortableTarget; identity: PortableSourceIdentity; selection: Selection; dryRun?: boolean;
  verifiedBy: Verification; fetchV2Only: FetchOnly<T>;
}): PortableV2Ticket<T> | null {
  const identity = normalizeIdentity(verified.identity), scope = portableScope(verified.selection, verified.dryRun);
  if (!identity || !scope || identity.transport !== verified.target.transport
    || verified.verifiedBy !== expectedVerification(verified.target) || typeof verified.fetchV2Only !== "function") return null;
  const t = verified.target;
  if (t.transport === "http" ? !nonempty(t.peerId) : !nonempty(t.host) || !nonempty(t.home)) return null;
  const target: PortableTarget = t.transport === "http" ? { transport: "http", peerId: t.peerId }
    : { transport: "ssh", host: t.host, home: t.home };
  const request = Object.freeze({ target: Object.freeze(target), identity: Object.freeze(identity), scope });
  const ticket = Object.freeze({}) as PortableV2Ticket<T>;
  tickets.set(ticket, { host, request, fetchV2Only: verified.fetchV2Only });
  return ticket;
}

export type RequiredPortableV2<T> = Readonly<{
  /** Announcement is a refusal hint; it never grants access, even when it advertises v2. */
  announcedVersion?: unknown;
  expectedIdentity?: PortableSourceIdentity;
  ticket?: PortableV2Ticket<T> | null;
  signal?: AbortSignal;
}>;

type Refusal = "old-version" | "unknown-version" | "unverified-source" | "different-target" | "different-identity" | "different-scope";
type PortableChoice<T> = { kind: "legacy" } | { kind: "refused"; reason: Refusal }
  | { kind: "v2"; request: BoundPortablePull; fetchV2Only: FetchOnly<T> };

/** Decide before any snapshot path, temp file, process, stream or fallback. No I/O. */
export function choosePortableSource<T>(host: object, target: PortableTarget, scope: PortableScope | null, requirement?: RequiredPortableV2<T>): PortableChoice<T> {
  if (requirement === undefined) return { kind: "legacy" };
  const source = requirement?.ticket ? tickets.get(requirement.ticket) as BoundV2<T> | undefined : undefined;
  if (!source || source.host !== host) {
    const version = requirement?.announcedVersion;
    return { kind: "refused", reason: version === 1 ? "old-version" : version === 2 || requirement?.ticket ? "unverified-source" : "unknown-version" };
  }
  if (!sameTarget(target, source.request.target)) return { kind: "refused", reason: "different-target" };
  const identity = normalizeIdentity(requirement.expectedIdentity);
  if (!identity || !sameIdentity(identity, source.request.identity)) return { kind: "refused", reason: "different-identity" };
  const fixed = source.request.scope;
  if (!scope || scope.strip !== fixed.strip || scope.since !== fixed.since || scope.dryRun !== fixed.dryRun
    || scope.parts.length !== fixed.parts.length || scope.parts.some((part, i) => part !== fixed.parts[i]))
    return { kind: "refused", reason: "different-scope" };
  return { kind: "v2", request: source.request, fetchV2Only: source.fetchV2Only };
}

export class PortableV2RequiredError extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super("此拉取需要已核实的 SQLite portable v2 源端，不使用旧版快照");
    this.name = "PortableV2RequiredError";
    this.reason = reason;
  }
}

/** Only the verified v2 adapter can run on this branch; errors and cancellation never downgrade. */
export async function pullVerifiedPortableV2<T>(host: object, target: PortableTarget, scope: PortableScope | null, requirement: RequiredPortableV2<T>): Promise<T> {
  const signal = requirement?.signal;
  signal?.throwIfAborted();
  const plan = choosePortableSource(host, target, scope, requirement);
  if (plan.kind !== "v2") throw new PortableV2RequiredError(plan.kind === "refused" ? plan.reason : "unverified-source");
  const result = await plan.fetchV2Only(plan.request, signal);
  signal?.throwIfAborted();
  return result;
}
