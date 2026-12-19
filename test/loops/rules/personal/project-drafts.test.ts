import { rmSync } from "node:fs";
import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { exec, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity, OWNER, removeMember } from "../../../../src/core/users.ts";
import { resolveAuth } from "../../../../src/kernel/identity/http.ts";
import { createSession, revokeSessionHash, SESSION_COOKIE } from "../../../../src/kernel/identity/login/sessions.ts";
import { PERSONAL_RULE_DRAFT_TRIAL_DDL } from "../../../../src/loops/rules/personal/draft-schema.ts";
import { personalProjectDraft, personalRuleDraft, type PersonalRuleDraftResult } from "../../../../src/loops/rules/personal/draft-store.ts";
import { testApp } from "../../../helpers.ts";

const team = "fixture-team", other = "fixture-other", alice = "fixture-alice", bob = "fixture-bob", guest = "fixture-guest";
const text = { name: "合成模板", description: "两个成员从同一份可见文字各自建立，无关联或继承。" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });
function fixture() {
  const app = testApp();
  const server = Fastify(); // Only synthetic inject; no real listener or production route registration.
  cleanups.push(async () => { await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
  exec(app.db, PERSONAL_RULE_DRAFT_TRIAL_DDL);
  for (const id of [team, other]) createSpace(app, { id, name: id, kind: "project" });
  for (const id of [alice, bob, guest, OWNER]) {
    if (id !== OWNER) createUser(app, { id, name: id, role: id === guest ? "viewer" : "member" });
    addMember(app, team, id, "reader");
    run(app.db, "insert into personal_rule_storage_grants(personal_owner_id,allowed) values(?,1)", id);
  }
  addMember(app, other, alice, "reader");
  for (const id of [alice, bob]) {
    linkIdentity(app, id, "lark", "ou_synthetic_" + id);
    run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", "oc_synthetic_shared", id, "2026-01-01T00:00:00.000Z");
  }
  server.post<{ Params: { project: string } }>("/api/fixture/:project", req =>
    personalProjectDraft(app, resolveAuth(app, req), req.params.project, req.body));
  const login = (id: string) => createSession(app, id, { via: "synthetic" });
  const ask = async (token: string, body: Record<string, unknown>, project = team) =>
    (await server.inject({ method: "POST", url: "/api/fixture/" + project, payload: body,
      headers: { host: "example.test", origin: "https://example.test", cookie: SESSION_COOKIE + "=" + token } })).json<PersonalRuleDraftResult>();
  return { app, ask, login };
}

it("会话中的成员只见本项目自己的草稿，主人无旁观权；模板文本复制不会联动或借入共享规则配置", async () => {
  const { app, ask, login } = fixture();
  const a = login(alice).token, b = login(bob).token, owner = login(OWNER).token;
  const make = { op: "create", draft: text };
  const A = await ask(a, make), B = await ask(b, make), C = await ask(a, make), D = await ask(a, make, other);
  if (A.outcome !== "ok" || B.outcome !== "ok" || C.outcome !== "ok" || D.outcome !== "ok") throw Error("expected private fixtures");
  const readA = { op: "read", ruleId: A.draft.id };
  for (const t of [b, owner]) {
    expect(await ask(t, readA)).toEqual({ outcome: "not-found" });
    expect(await ask(t, { op: "update", ruleId: A.draft.id, revision: 1, draft: text })).toEqual({ outcome: "not-found" });
    expect(await ask(t, { op: "delete", ruleId: A.draft.id, revision: 1 })).toEqual({ outcome: "not-found" });
  }
  expect(await ask(owner, { op: "list" })).toEqual({ outcome: "listed", drafts: [], next: null });
  expect(await ask(b, { op: "list" })).toEqual({ outcome: "listed", drafts: [B.draft], next: null });
  expect(await ask(a, { op: "list" }, other)).toEqual({ outcome: "listed", drafts: [D.draft], next: null });
  const [first, second] = [A.draft, C.draft].sort((l, r) => l.id < r.id ? -1 : 1);
  expect(await ask(a, { op: "list", limit: 1 })).toEqual({ outcome: "listed", drafts: [first], next: first.id });
  expect(await ask(a, { op: "list", limit: 1, after: first.id })).toEqual({ outcome: "listed", drafts: [second], next: null });
  expect(await ask(a, { op: "list", limit: 51 })).toEqual({ outcome: "invalid" });
  expect(await ask(a, readA, other)).toEqual({ outcome: "not-found" });
  expect(personalRuleDraft(app, { userId: alice }, readA)).toEqual({ outcome: "not-found" });
  expect(await ask(a, { op: "update", ruleId: A.draft.id, revision: 1, draft: { ...text, description: "仅甲" } })).toMatchObject({ outcome: "ok", draft: { revision: 2 } });
  expect(await ask(a, { op: "delete", ruleId: A.draft.id, revision: 1 })).toEqual({ outcome: "conflict" });
  expect(await ask(b, { op: "read", ruleId: B.draft.id })).toEqual(B);
  for (const field of ["templateId", "ownerId", "sessionHash", "enabled", "actions", "payerId", "runAs", "sourceSpaceId"])
    expect(await ask(a, { ...make, draft: { ...text, [field]: bob } })).toEqual({ outcome: "invalid" });
  expect(await ask(a, { op: "list", userId: bob })).toEqual({ outcome: "invalid" });
});

it("项目撤席、许可撤回、受限或撤销的会话、访客和本机兜底均不允许，改投另一项目也不能读", async () => {
  const { app, ask, login } = fixture();
  const session = login(alice);
  const auth = { userId: alice, via: "session" as const, restricted: false, sessionHash: session.idHash };
  const made = await ask(session.token, { op: "create", draft: text });
  if (made.outcome !== "ok") throw Error("expected private fixture");
  const read = { op: "read", ruleId: made.draft.id };
  expect(personalProjectDraft(app, { ...auth, userId: bob }, team, read)).toEqual({ outcome: "blocked" });
  expect(await ask(createSession(app, alice, { via: "synthetic", restricted: true }).token, read)).toEqual({ outcome: "blocked" });
  expect(await ask(login(guest).token, { op: "create", draft: text })).toEqual({ outcome: "blocked" });
  for (const via of ["local", "token"] as const)
    expect(personalProjectDraft(app, { ...auth, via }, team, read)).toEqual({ outcome: "blocked" });
  removeMember(app, team, alice);
  for (const req of [read, { op: "list" }, { op: "create", draft: text }, { op: "delete", ruleId: made.draft.id, revision: 1 }])
    expect(personalProjectDraft(app, auth, team, req)).toEqual({ outcome: "blocked" });
  expect(await ask(session.token, read, other)).toEqual({ outcome: "not-found" });
  addMember(app, team, alice, "reader");
  run(app.db, "update personal_rule_storage_grants set allowed=0 where personal_owner_id=?", alice);
  expect(personalProjectDraft(app, auth, team, read)).toEqual({ outcome: "blocked" });
  run(app.db, "update personal_rule_storage_grants set allowed=1 where personal_owner_id=?", alice);
  expect(personalProjectDraft(app, auth, team, read)).toEqual(made);
  revokeSessionHash(app, session.idHash);
  expect(personalProjectDraft(app, auth, team, read)).toEqual({ outcome: "blocked" });
  expect(await ask(session.token, read)).toEqual({ outcome: "blocked" });
});
