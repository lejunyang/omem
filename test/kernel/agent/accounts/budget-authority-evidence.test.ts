import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createUser, OWNER } from "../../../../src/core/users.ts";
import { keyedProfiles } from "../../../../src/core/config.ts";
import { accountEntry, accountRun, accountToken, TOKEN_PROVIDER } from "../../../../src/kernel/agent/accounts/state.ts";
import { recordRunAI } from "../../../../src/kernel/agent/accounts/run-account.ts";
import { keyEnv, setKey, useKeyHome, withKeyedUser } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { planModelAdmission } from "../../../../src/kernel/agent/ai/budget-contract.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { runSubjects } from "../../../../src/kernel/identity/run-subjects.ts";
import { closeVault, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { sqliteTestApp } from "../../../helpers.ts";
import { fixtureAuthority, fixtureBucket, type FixtureEvidence } from "./budget-authority-fixture.ts";

const one = "fixture-member-a", two = "fixture-member-b", instanceId = "fixture-instance", now = 30;
const picked = { instanceId, rootId: "root-a", invocationId: "business-a", selectionId: "selected-a" };
const other = { ...picked, rootId: "root-b", invocationId: "business-b", selectionId: "selected-b" };
const memberA = { kind: "member-byok" as const, instanceId, memberId: one, ref: "opaque-member-slot-a", version: "v1" };
const memberB = { kind: "member-byok" as const, instanceId, memberId: two, ref: "opaque-member-slot-b", version: "v1" };
const team = { kind: "instance-key" as const, instanceId, ref: "opaque-instance-slot", version: "v1" };
const realm = { issuer: "fixture-issuer", quotaRealm: "project", accountRef: "attested-quota-entity-1" };
const secondRealm = { ...realm, accountRef: "attested-quota-entity-2" };
const live = (stamp: string) => ({ status: "current" as const, until: 90, stamp });

function evidence(): FixtureEvidence {
  const e: FixtureEvidence = { roots: [], invocations: [], selections: [], grants: [], proofs: [], funding: [] };
  for (const [r, subject, credential] of [[picked, one, memberA], [other, two, memberB]] as const) {
    e.roots.push({ instanceId, rootId: r.rootId, taskId: "task", forUserId: subject, payerId: subject, origin: "event", deadline: 100 });
    e.invocations.push({ instanceId, rootId: r.rootId, invocationId: r.invocationId, taskId: "task", resource: "fixture-space", stage: "decision-request" });
    const routeBinding = "opaque-host-route-" + subject;
    e.selections.push({ ...r, ...live("host-selection-" + subject), senderId: subject, credential, routeBinding, alias: "same-display-alias" });
    e.grants.push({ ...e.invocations.at(-1)!, ...live("scope-" + subject), senderId: subject, subjectId: subject });
    e.proofs.push({ credential, routeBinding, account: realm, ...live("verified-" + subject) });
    e.funding.push({ instanceId, rootId: r.rootId, payerId: subject, credential, routeBinding, accountBucket: fixtureBucket(realm), ...live("payer-" + subject) });
  }
  return e;
}
function candidate(e: FixtureEvidence, ref = picked) {
  const result = fixtureAuthority(e, ref, now);
  if (result.state !== "identity-candidate") throw new Error(result.reason);
  return result.authority;
}

describe("A4 only joins matching host identity evidence; it does not authorize or reserve", () => {
  it("the same independently attested upstream quota entity deduplicates two aliases without sharing member credentials or spend approval", () => {
    const e = evidence();
    e.selections[1].alias = "different-alias";
    const a = candidate(e), b = candidate(e, other);
    expect(a.identity).toMatchObject({ senderId: one, payerId: one, accountBucket: fixtureBucket(realm) });
    expect(b.identity).toMatchObject({ senderId: two, payerId: two, accountBucket: a.identity.accountBucket });
    expect(a.scope.stamp).not.toBe(b.scope.stamp);
    expect(a.identity.grantStamp).not.toBe(b.identity.grantStamp);
    const alias2 = { ...picked, selectionId: "another-route" };
    e.selections.push({ ...e.selections[0], ...alias2, alias: "another-display" });
    expect(candidate(e, alias2)).toEqual(a); // The host business key stays stable across route aliases.
    expect(a.root).not.toBe(e.roots[0]); // Consumers cannot rewrite the host's snapshot.
    expect(planModelAdmission({ taskId: a.root.taskId, version: "fixture-policy", origins: ["event"], priority: "P2",
      onLightUnavailable: "hold", onCapacityUnavailable: "skip" },
    { rootId: a.root.rootId, invocationId: a.invocationId, attemptId: "fixture-attempt", stage: "decision-request" }, a, "ready", now))
      .toEqual({ next: "deny", reason: "authority", minimum: null }); // No route grant or send right.
  });

  it("same aliases cannot supply account proof or imply one quota realm; the upstream quota realm matters", () => {
    const e = evidence();
    e.proofs[1].account = secondRealm;
    expect(fixtureAuthority(e, other, now)).toEqual({ state: "unknown", reason: "payer-approval" });
    e.funding[1].accountBucket = fixtureBucket(secondRealm);
    expect(candidate(e, other).identity.accountBucket).not.toBe(candidate(e).identity.accountBucket);
    e.proofs = [e.proofs[0]];
    expect(fixtureAuthority(e, other, now)).toEqual({ state: "unknown", reason: "account-proof" });
    // A genuine collision of upstream IDs in a distinct provider/partition must not merge accounts.
    expect(fixtureBucket({ ...realm, issuer: "another-issuer" })).not.toBe(fixtureBucket(realm));
    expect(fixtureBucket({ ...realm, quotaRealm: "account" })).not.toBe(fixtureBucket(realm));
  });

  it("does not treat a different member or an instance key as a replacement for an isolated member credential", () => {
    const e = evidence();
    e.selections[0].credential = memberB;
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "credential-scope" });
    e.selections[0].credential = team;
    const routeBinding = e.selections[0].routeBinding = "explicit-instance-route";
    e.proofs.push({ credential: team, routeBinding, account: realm, ...live("team-account") });
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "payer-approval" });

    // A separately created, explicitly approved instance-funded root can use that instance key.
    const funded = { ...picked, rootId: "instance-funded-work" };
    const payer = "fixture-instance-funder";
    e.roots.push({ ...e.roots[0], rootId: funded.rootId, payerId: payer });
    e.invocations.push({ ...e.invocations[0], rootId: funded.rootId });
    e.grants.push({ ...e.grants[0], rootId: funded.rootId });
    e.selections.push({ ...e.selections[0], rootId: funded.rootId });
    e.funding.push({ instanceId, rootId: funded.rootId, payerId: payer, credential: team, routeBinding, accountBucket: fixtureBucket(realm), ...live("explicit-instance-funding") });
    expect(candidate(e, funded).identity).toMatchObject({ senderId: one, payerId: payer, accountBucket: fixtureBucket(realm) });
    e.selections.at(-1)!.credential = memberA;
    expect(fixtureAuthority(e, funded, now)).toEqual({ state: "unknown", reason: "credential-scope" });
    e.selections.at(-1)!.credential = { ...team, instanceId: "different-instance" };
    expect(fixtureAuthority(e, funded, now)).toEqual({ state: "unknown", reason: "credential-scope" });
  });

  it("returns unknown for missing/unregistered root and business invocation; keys supplied by the caller do not create authority", () => {
    const e = evidence();
    const forged = { ...picked, rootId: "unknown-root", userId: one, runId: picked.rootId, accountBucket: fixtureBucket(realm) };
    expect(fixtureAuthority(e, forged, now)).toEqual({ state: "unknown", reason: "root" });
    expect(fixtureAuthority(e, { ...picked, invocationId: "new-caller-id" }, now)).toEqual({ state: "unknown", reason: "invocation" });
    expect(fixtureAuthority(e, { ...picked, selectionId: "route-not-chosen-by-host" }, now)).toEqual({ state: "unknown", reason: "selection" });
    expect(fixtureAuthority(e, { ...picked, instanceId: "different-instance" }, now)).toEqual({ state: "unknown", reason: "root" });
    e.selections[0].status = "revoked";
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "selection" });
  });

  it("another instance cannot attest this member or fill its credential, even with the same slot, version and route string", () => {
    const e = evidence();
    const foreign = { ...memberA, instanceId: "different-instance" };
    e.proofs[0].credential = foreign;
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "account-proof" });
    e.proofs[0].credential = memberA; e.funding[0].credential = foreign;
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "payer-approval" });
    e.selections[0].credential = foreign;
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "credential-scope" });
  });

  it("the same credential is not proof for another actual upstream route or its spending approval", () => {
    const e = evidence();
    const bound = e.selections[0].routeBinding = "new-project-with-same-credential";
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "account-proof" });
    e.proofs.push({ ...e.proofs[0], routeBinding: bound, account: secondRealm });
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "payer-approval" });
    e.funding.push({ ...e.funding[0], routeBinding: bound, accountBucket: fixtureBucket(secondRealm) });
    expect(candidate(e).identity).toMatchObject({ payerId: one, accountBucket: fixtureBucket(secondRealm) });
  });

  it("rejects wrong sender/resource, stale or ambiguous proofs, changed credential version, and changed payer consent", () => {
    const e = evidence();
    e.grants[0].senderId = two;
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "resource-grant" });
    e.grants[0].senderId = one; e.grants[0].resource = "wrong-space";
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "resource-grant" });
    e.grants[0].resource = e.invocations[0].resource;
    e.grants[0].status = "revoked";
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "resource-grant" });
    e.grants[0].status = "current";
    e.proofs[0].until = now;
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "account-proof" });
    e.proofs[0].until = 90;
    e.proofs.push({ ...e.proofs[0], account: secondRealm });
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "account-proof" });
    e.proofs.pop();
    e.selections[0].credential = { ...memberA, version: "v2" };
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "account-proof" });
    e.proofs[0].credential = e.selections[0].credential;
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "payer-approval" });
    e.funding[0].credential = e.selections[0].credential; e.funding[0].payerId = two;
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "payer-approval" });
    e.funding[0].payerId = one; e.funding[0].status = "revoked";
    expect(fixtureAuthority(e, picked, now)).toEqual({ state: "unknown", reason: "payer-approval" });
  });
});

const apps: ReturnType<typeof sqliteTestApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) {
    closeVault(app.home); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  }
});
it("existing keyed homes separate members, not funding; native pasted keys and old run history do not authorize a decision", () => {
  const app = sqliteTestApp();
  apps.push(app); useKeyHome(app.home);
  for (const member of [one, two]) createUser(app, { id: member, name: "虚构成员" });
  app.config.ai.providers = [{ id: "fixture-provider", name: "", kind: "openai-compatible", baseUrl: "https://fixture.example.invalid/v1",
    backends: ["codex"], models: ["fixture-model"] }];
  const instanceKey = "fixture-instance-secret";
  setKey(app.home, "fixture-provider", instanceKey);
  const profile = keyedProfiles(app.config)[0];
  const a = withKeyedUser(profile, one, OWNER), b = withKeyedUser(profile, two, OWNER);
  const envA = keyEnv(a), envB = keyEnv(b);
  expect(envA.CODEX_HOME).not.toBe(envB.CODEX_HOME);
  expect(envA.OMEM_AI_KEY).toBe(instanceKey);
  expect(envB.OMEM_AI_KEY).toBe(instanceKey);

  const native = accountEntry(app, "gemini")!;
  const memberKey = "fixture-member-secret";
  const account = { userId: one, provider: TOKEN_PROVIDER(native.id), accountId: native.id, accountName: "示例原生后端", scopes: [] };
  const connection = storeConnection(app, { ...account, accessToken: memberKey });
  expect(connection.accountId).toBe(native.id); // The native save path stores the backend id here, not an upstream account number.
  expect(accountToken(app, two, native.id)).toBeNull();
  expect(accountRun(app, one, native).env?.GEMINI_API_KEY).toBe(memberKey);
  expect(accountRun(app, two, native).env?.GEMINI_API_KEY).toBeUndefined();
  expect(keyEnv(a).OMEM_AI_KEY).not.toBe(memberKey); // No fallback to member BYOK for the instance slot.
  const rotated = storeConnection(app, { ...account, accessToken: "fixture-member-rotated" });
  expect(rotated.id).toBe(connection.id); // The connection ID survives key replacement; it is not a version.
  expect(accountRun(app, one, native).env?.GEMINI_API_KEY).toBe("fixture-member-rotated");
  setKey(app.home, "fixture-provider", "fixture-instance-rotated");
  expect(keyEnv(a)).toMatchObject({ CODEX_HOME: envA.CODEX_HOME, OMEM_AI_KEY: "fixture-instance-rotated" });
  expect(keyEnv(b)).toMatchObject({ CODEX_HOME: envB.CODEX_HOME, OMEM_AI_KEY: "fixture-instance-rotated" });

  const old = createRun(app, { kind: "heartbeat", userId: one, title: "虚构任务" });
  recordRunAI(app, old.id, a, false);
  expect(runSubjects(app, old.id)).toEqual({ beneficiaryId: one, identityId: one, payerId: OWNER });
  const oldFacts = { ...picked, rootId: old.id, runId: old.id, payerId: OWNER, connectionId: connection.id };
  const noA4Registry: FixtureEvidence = { roots: [], invocations: [], selections: [], grants: [], proofs: [], funding: [] };
  expect(fixtureAuthority(noA4Registry, oldFacts, now)).toEqual({ state: "unknown", reason: "root" });
});
