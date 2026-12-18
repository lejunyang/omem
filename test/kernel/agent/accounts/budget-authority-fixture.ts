// A4 identity evidence prototype. These inputs pretend to be independent host-owned records.
// There is no loader or authority adapter for production data; candidate does not mean admitted.
import { beforeDeadline, type AdmissionAuthority, type BudgetRoot, type ModelRouteGrant } from "../../../../src/kernel/agent/ai/budget-contract.ts";

type Ref = { instanceId: string; rootId: string; invocationId: string; selectionId: string };
type Invocation = Pick<Ref, "instanceId" | "rootId" | "invocationId"> & { taskId: string; resource: string; stage: "decision-request" };
type Live = { status: "current" | "revoked"; stamp: string; until: number };
type Source = { kind: "member-byok"; memberId: string } | { kind: "instance-key" };
type Credential = Source & { instanceId: string; ref: string; version: string };
type Selection = Ref & Live & { credential: Credential; senderId: string; routeBinding: string; alias: string };
type Grant = Live & Invocation & { subjectId: string; senderId: string };
type Account = { issuer: string; quotaRealm: string; accountRef: string };
type Proof = Live & { credential: Credential; routeBinding: string; account: Account };
type Funding = Live & { instanceId: string; rootId: string; payerId: string; credential: Credential; routeBinding: string; accountBucket: string };
export type FixtureEvidence = {
  roots: BudgetRoot[];
  invocations: Invocation[];
  selections: Selection[];
  grants: Grant[];
  proofs: Proof[];
  funding: Funding[];
};
type PartialAuthority = Pick<AdmissionAuthority, "root" | "invocationId" | "scope"> & {
  identity: Pick<ModelRouteGrant, "senderId" | "payerId" | "accountBucket" | "grantStamp">;
};
type Missing = "root" | "invocation" | "selection" | "resource-grant" | "credential-scope" | "account-proof" | "payer-approval";
const unknown = (reason: Missing) => ({ state: "unknown" as const, reason });
const live = (row: Live, now: number) => row.status === "current" && !!row.stamp && beforeDeadline(now, row.until);
const nonblank = (text: string) => typeof text === "string" && !!text.trim();
const sameBinding = (a: Credential, b: Credential) =>
  a.instanceId === b.instanceId && a.ref === b.ref && a.version === b.version &&
  (a.kind === "instance-key" ? b.kind === a.kind : b.kind === a.kind && a.memberId === b.memberId);
// The account key is not a key hash, route alias, IP, login name, token id, or a display/model name.
export const fixtureBucket = ({ issuer, quotaRealm, accountRef }: Account) => JSON.stringify([issuer, quotaRealm, accountRef]);

// Reject duplicate live evidence rather than depending on a provider/fallback ordering.
const exactly = <T>(rows: readonly T[], matches: (row: T) => boolean): T | undefined => {
  const matching = rows.filter(matches);
  return matching.length === 1 ? matching[0] : undefined;
};
export function fixtureAuthority(e: FixtureEvidence, ref: Ref, now: number): ReturnType<typeof unknown> | { state: "identity-candidate"; authority: PartialAuthority } {
  const thisRoot = (r: { instanceId: string; rootId: string }) => r.instanceId === ref.instanceId && r.rootId === ref.rootId;
  const thisInvocation = (r: Invocation | Selection) => thisRoot(r) && r.invocationId === ref.invocationId;
  const root = exactly(e.roots, thisRoot);
  if (!root || ![root.rootId, root.instanceId, root.taskId, root.forUserId, root.payerId].every(nonblank) || !beforeDeadline(now, root.deadline)) return unknown("root");
  const invocation = exactly(e.invocations, thisInvocation);
  if (!invocation || !nonblank(invocation.invocationId) || !nonblank(invocation.resource) || invocation.taskId !== root.taskId || invocation.stage !== "decision-request") return unknown("invocation");
  const selected = exactly(e.selections, s => thisInvocation(s) && s.selectionId === ref.selectionId && live(s, now));
  if (!selected || !nonblank(selected.selectionId) || !nonblank(selected.senderId) || !nonblank(selected.routeBinding)) return unknown("selection");
  const grant = exactly(e.grants, g => thisInvocation(g) && g.taskId === invocation.taskId && g.resource === invocation.resource && g.stage === invocation.stage
    && g.subjectId === root.forUserId && g.senderId === selected.senderId && live(g, now));
  if (!grant) return unknown("resource-grant");
  const credential = selected.credential;
  // Deliberately no loans or fallback from member key to instance key. An instance can sponsor a
  // member only when that route and payer were backed by separate funding evidence for this root.
  if (![credential.ref, credential.version].every(nonblank) || credential.instanceId !== root.instanceId
    || credential.kind === "member-byok" && (credential.memberId !== selected.senderId
      || credential.memberId !== root.forUserId || credential.memberId !== root.payerId)) return unknown("credential-scope");
  const account = exactly(e.proofs, p => p.routeBinding === selected.routeBinding && sameBinding(p.credential, credential) && live(p, now));
  if (!account || ![account.account.issuer, account.account.quotaRealm, account.account.accountRef].every(nonblank)) return unknown("account-proof");
  const accountBucket = fixtureBucket(account.account);
  const funding = exactly(e.funding, f => thisRoot(f) && f.payerId === root.payerId && sameBinding(f.credential, credential)
    && f.routeBinding === selected.routeBinding && f.accountBucket === accountBucket && live(f, now));
  if (!funding) return unknown("payer-approval");
  const { rootId, instanceId, taskId, forUserId, payerId, origin, deadline, protection } = root;
  const sealed: BudgetRoot = { rootId, instanceId, taskId, forUserId, payerId, origin, deadline, ...(protection ? {
    protection: { factId: protection.factId, until: protection.until, privateTarget: protection.privateTarget },
  } : {}) };
  return { state: "identity-candidate", authority: {
    root: sealed, invocationId: invocation.invocationId, scope: { status: "allowed", stamp: grant.stamp },
    identity: { senderId: selected.senderId, payerId: root.payerId, accountBucket,
      grantStamp: JSON.stringify([grant.stamp, selected.stamp, funding.stamp, account.stamp, selected.routeBinding, credential.ref, credential.version]) },
  } };
}
